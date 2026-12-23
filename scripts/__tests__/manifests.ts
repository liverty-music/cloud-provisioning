import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parseAllDocuments } from 'yaml'

const root = join(import.meta.dirname, '..', '..')

/**
 * Every manifest of a kind this repository writes itself, patches included;
 * vendored charts are left out.
 */
export function manifestsOfKind(kind: string) {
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
			.filter((manifest) => manifest?.kind === kind)
			.map((manifest) => ({ file, manifest })),
	)
}
