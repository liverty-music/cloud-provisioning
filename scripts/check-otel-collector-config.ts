// Check that the OpenTelemetry Collector starts with the configuration its
// Deployment mounts.
//
// A Renovate bump of `otel/opentelemetry-collector-contrib` can remove a
// configuration key the ConfigMap still uses: v0.167.0 removed the legacy
// `metrics.exclude` of the filter processor, the new Pod crash-looped
// ("'metrics' has invalid keys: exclude") and only the old Pod kept serving.
// The manifest checks (kube-linter, kubeconform) cannot see this, because the
// collector configuration is one opaque string to them.
//
// For each rendered overlay that holds the `otel-collector` Deployment and its
// `otel-collector-config` ConfigMap, this runs the Deployment's own image with
// `validate --config` (the collector's offline config check, which does not
// start any receiver or exporter). It needs Docker.
//
// Usage:
//   node scripts/check-otel-collector-config.ts /tmp/rendered
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import {
	asArray,
	get,
	loadRendered,
	type Manifest,
} from './rendered-manifests.ts'

const CONFIG_MAP = 'otel-collector-config'
const DEPLOYMENT = 'otel-collector'
const CONFIG_KEY = 'config.yaml'

export interface CollectorSetup {
	image: string
	config: string
}

// Returns the image of the `otel-collector` container and the collector
// configuration of the ConfigMap, or undefined when the docs hold no collector.
export function findCollectorSetup(
	docs: Manifest[],
): CollectorSetup | undefined {
	const configMap = docs.find(
		(doc) =>
			doc.kind === 'ConfigMap' &&
			get(doc, 'metadata', 'name') === CONFIG_MAP,
	)
	const deployment = docs.find(
		(doc) =>
			doc.kind === 'Deployment' &&
			get(doc, 'metadata', 'name') === DEPLOYMENT,
	)
	if (!configMap || !deployment) {
		return undefined
	}
	const config = get(configMap, 'data', CONFIG_KEY)
	const container = asArray(
		get(deployment, 'spec', 'template', 'spec', 'containers'),
	).find((c) => get(c, 'name') === DEPLOYMENT)
	const image = get(container, 'image')
	if (typeof config !== 'string' || typeof image !== 'string') {
		throw new Error(
			`${CONFIG_MAP} has no ${CONFIG_KEY}, or ${DEPLOYMENT} has no container named ${DEPLOYMENT} with an image`,
		)
	}
	return { image, config }
}

function validate(setup: CollectorSetup): { ok: boolean; output: string } {
	const dir = mkdtempSync(join(tmpdir(), 'otel-config-'))
	try {
		const file = join(dir, CONFIG_KEY)
		writeFileSync(file, setup.config)
		const result = spawnSync(
			'docker',
			[
				'run',
				'--rm',
				'-v',
				`${file}:/config.yaml:ro`,
				setup.image,
				'validate',
				'--config=/config.yaml',
			],
			{ encoding: 'utf8' },
		)
		if (result.error) {
			throw result.error
		}
		return {
			ok: result.status === 0,
			output: `${result.stdout}${result.stderr}`.trim(),
		}
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

function main(target: string | undefined): number {
	if (!target) {
		console.error(
			'Usage: check-otel-collector-config.ts <directory-or-file>',
		)
		return 2
	}
	let checked = 0
	let failed = false
	for (const { path, docs } of loadRendered(target)) {
		const setup = findCollectorSetup(docs)
		if (!setup) {
			continue
		}
		checked++
		const name = basename(path, '.yaml')
		const { ok, output } = validate(setup)
		if (ok) {
			console.log(`OK: [${name}] the collector accepts its configuration`)
		} else {
			console.log(
				`ERROR: [${name}] ${setup.image} rejects its configuration:\n${output}`,
			)
			failed = true
		}
	}
	if (checked === 0) {
		console.log('ERROR: no rendered overlay holds the otel-collector')
		return 1
	}
	return failed ? 1 : 0
}

if (import.meta.main) {
	process.exitCode = main(process.argv[2])
}
