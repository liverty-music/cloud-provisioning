import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { isDownloadError, render } from '../kustomize-build.ts'

const JWT_EXPIRED =
	'Error: Error: failed to fetch https://github.com/zitadel/zitadel-charts/releases/download/zitadel-10.5.0/zitadel-10.5.0.tgz : 618 jwt:expired\n: unable to run: helm pull'

/**
 * Writes a stand-in for `kustomize` that fails its first `failures` runs with
 * `message` and then prints a manifest. Returns its path and the file that
 * counts its runs.
 */
function fakeKustomize(failures: number, message: string) {
	const dir = mkdtempSync(join(tmpdir(), 'kustomize-build-'))
	const counter = join(dir, 'runs')
	const command = join(dir, 'kustomize')
	writeFileSync(
		command,
		[
			'#!/bin/sh',
			`n=$(cat "${counter}" 2>/dev/null || echo 0)`,
			'n=$((n + 1))',
			`echo $n > "${counter}"`,
			`if [ "$n" -le ${failures} ]; then`,
			`  printf '%s\\n' '${message.replaceAll("'", "'\\''")}' >&2`,
			'  exit 1',
			'fi',
			'echo "kind: ConfigMap"',
		].join('\n'),
	)
	chmodSync(command, 0o755)
	return {
		command,
		output: join(dir, 'out.yaml'),
		runs: () => Number(readFileSync(counter, 'utf8')),
	}
}

function options(command: string) {
	const logged: string[] = []
	return {
		logged,
		options: {
			command,
			attempts: 3,
			delayMs: 0,
			log: (message: string) => logged.push(message),
		},
	}
}

describe('isDownloadError', () => {
	it('recognises Helm failing to fetch a chart', () => {
		expect(isDownloadError(JWT_EXPIRED)).toBe(true)
		expect(
			isDownloadError(
				'Error: failed to fetch https://x/y.tgz : 502 Bad Gateway',
			),
		).toBe(true)
	})

	it('does not recognise any other error', () => {
		expect(isDownloadError('Error: unknown field "foo"')).toBe(false)
		expect(isDownloadError('')).toBe(false)
	})
})

describe('render', () => {
	it('renders on the first attempt without a retry', async () => {
		const fake = fakeKustomize(0, '')
		const { options: opts, logged } = options(fake.command)

		expect(await render('k8s/x/overlays/dev', fake.output, opts)).toBe(0)
		expect(readFileSync(fake.output, 'utf8')).toBe('kind: ConfigMap\n')
		expect(fake.runs()).toBe(1)
		expect(logged).toEqual([])
	})

	it('retries a failed chart download and keeps the rendered output', async () => {
		const fake = fakeKustomize(2, JWT_EXPIRED)
		const { options: opts, logged } = options(fake.command)

		expect(await render('k8s/x/overlays/dev', fake.output, opts)).toBe(0)
		expect(readFileSync(fake.output, 'utf8')).toBe('kind: ConfigMap\n')
		expect(fake.runs()).toBe(3)
		// Each failed attempt's error is printed, then the retry notice.
		expect(
			logged.filter((m) => m.includes('618 jwt:expired')),
		).toHaveLength(2)
		expect(logged.filter((m) => m.includes('retrying'))).toHaveLength(2)
	})

	it('gives up after the last attempt and fails', async () => {
		const fake = fakeKustomize(10, JWT_EXPIRED)
		const { options: opts } = options(fake.command)

		expect(await render('k8s/x/overlays/dev', fake.output, opts)).toBe(1)
		expect(fake.runs()).toBe(3)
	})

	it('says so, and does not retry, when kustomize cannot start', async () => {
		const fake = fakeKustomize(0, '')
		const { options: opts, logged } = options(`${fake.command}-missing`)

		expect(await render('k8s/x/overlays/dev', fake.output, opts)).toBe(1)
		expect(logged.join('\n')).toContain('ENOENT')
		expect(logged.some((m) => m.includes('retrying'))).toBe(false)
	})

	it('does not retry any other error', async () => {
		const fake = fakeKustomize(10, 'Error: unknown field "foo"')
		const { options: opts, logged } = options(fake.command)

		expect(await render('k8s/x/overlays/dev', fake.output, opts)).toBe(1)
		expect(fake.runs()).toBe(1)
		expect(logged.join('\n')).toContain('unknown field "foo"')
		expect(logged.some((m) => m.includes('retrying'))).toBe(false)
	})
})
