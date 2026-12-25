// Renders one kustomize overlay with Helm charts enabled, and retries a chart
// download that fails.
//
// `kustomize build --enable-helm` runs `helm pull` for every chart an overlay
// names, and some of them (Zitadel, for example) come from GitHub release assets. From
// 2026-12-01 GitHub's release-assets host answers about 2% of those requests
// with the non-standard status `618 jwt:expired`, which Helm reports as
//
//   Error: failed to fetch https://github.com/.../zitadel-10.5.0.tgz : 618 jwt:expired
//
// The request is valid: the next one, 150 ms later, succeeds (2 failures in 96
// `helm pull` on 16 runners; 0 in 320 `curl` requests to the same URLs). The
// kustomizations named twelve charts then, most of them release assets, so about one
// `make lint-k8s` in six failed, whether its steps ran in parallel, in sequence
// or alone (24 runs on a throwaway branch: 4 failures, every one this error).
// Nothing in this repository causes it, and GitHub's status page showed no
// incident.
//
// Only a failed download is retried, three times; every attempt's error is
// printed, so a download that keeps failing is as visible as before. Any other
// error (a bad patch, an unknown field) fails on the first attempt.
//
//   node scripts/kustomize-build.ts <overlay> <output-file>
import { spawnSync } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

/** Helm's message for a chart download that did not return the chart. */
const downloadError = /failed to fetch /

/** Whether kustomize's stderr says a chart download failed. */
export function isDownloadError(stderr: string): boolean {
	return downloadError.test(stderr)
}

export interface RenderOptions {
	/** The kustomize executable. */
	command: string
	/** Attempts in total, the first included. */
	attempts: number
	/** Wait between two attempts. */
	delayMs: number
	/** Where kustomize's stderr and the retry notices go. */
	log: (message: string) => void
}

/** Renders `overlay` into `output`; returns the exit status of the last attempt. */
export async function render(
	overlay: string,
	output: string,
	options: RenderOptions,
): Promise<number> {
	for (let attempt = 1; ; attempt++) {
		const fd = openSync(output, 'w')
		const result = spawnSync(
			options.command,
			[
				'build',
				'--enable-helm',
				'--load-restrictor=LoadRestrictionsNone',
				overlay,
			],
			{ stdio: ['ignore', fd, 'pipe'], encoding: 'utf8' },
		)
		closeSync(fd)
		if (result.error) {
			// The command could not start (not installed, not executable): there
			// is no stderr to show, and retrying cannot help.
			options.log(`${options.command}: ${result.error.message}`)
			return 1
		}
		if (result.stderr) {
			options.log(result.stderr.trimEnd())
		}
		if (result.status === 0) {
			return 0
		}
		if (
			!isDownloadError(result.stderr ?? '') ||
			attempt >= options.attempts
		) {
			return result.status ?? 1
		}
		options.log(
			`==> ${overlay}: a chart download failed (attempt ${attempt} of ${options.attempts}), retrying`,
		)
		await sleep(options.delayMs)
	}
}

async function main(): Promise<void> {
	const [overlay, output] = process.argv.slice(2)
	if (!overlay || !output) {
		console.error(
			'usage: node scripts/kustomize-build.ts <overlay> <output-file>',
		)
		process.exit(2)
	}
	process.exit(
		await render(overlay, output, {
			command: 'kustomize',
			attempts: 3,
			delayMs: 2000,
			log: (message) => console.error(message),
		}),
	)
}

if (import.meta.main) {
	await main()
}
